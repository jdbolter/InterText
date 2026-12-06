'use strict';

// H-039, H-040: a local model (LM Studio) for the synthetic readers (by default) or for the text's draft
// and revision pass, switched on by INTERTEXT_LOCAL_MODEL and otherwise absent.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const {
  DEFAULT_BASE_URL,
  fromChatCompletion,
  localClient,
  localModelSetting,
  localResponsesClient,
  readerOutputText,
  stripThinking,
  toChatCompletion,
  toReaderCompletion,
} = require('../../api/_lib/local-model');

test('off unless INTERTEXT_LOCAL_MODEL is set; the address defaults to LM Studio', () => {
  assert.equal(localModelSetting({}, 'readers'), null);
  assert.equal(localModelSetting({ INTERTEXT_LOCAL_MODEL: '  ' }, 'readers'), null);
  assert.deepEqual(localModelSetting({ INTERTEXT_LOCAL_MODEL: ' hemmingway-1 ' }, 'readers'), { model: 'hemmingway-1', baseURL: DEFAULT_BASE_URL, revision: true });
  assert.deepEqual(
    localModelSetting({ INTERTEXT_LOCAL_MODEL: 'm', INTERTEXT_LOCAL_BASE_URL: 'http://127.0.0.1:5000/v1/' }, 'readers'),
    { model: 'm', baseURL: 'http://127.0.0.1:5000/v1', revision: true },
  );
});

test('H-040: INTERTEXT_LOCAL_REVISION=off turns the local revision pass off', () => {
  assert.equal(localModelSetting({ INTERTEXT_LOCAL_MODEL: 'm', INTERTEXT_LOCAL_FOR: 'text', INTERTEXT_LOCAL_REVISION: 'off' }, 'text').revision, false);
  assert.equal(localModelSetting({ INTERTEXT_LOCAL_MODEL: 'm', INTERTEXT_LOCAL_FOR: 'text', INTERTEXT_LOCAL_REVISION: 'on' }, 'text').revision, true);
});

test('H-040: by default the local model is for the readers; INTERTEXT_LOCAL_FOR gives it the text, or both', () => {
  const on = { INTERTEXT_LOCAL_MODEL: 'm' };
  assert.ok(localModelSetting(on, 'readers'));
  assert.equal(localModelSetting(on, 'text'), null);
  assert.equal(localModelSetting({ ...on, INTERTEXT_LOCAL_FOR: 'text' }, 'readers'), null);
  assert.ok(localModelSetting({ ...on, INTERTEXT_LOCAL_FOR: 'text' }, 'text'));
  assert.ok(localModelSetting({ ...on, INTERTEXT_LOCAL_FOR: 'Both' }, 'text'));
  assert.ok(localModelSetting({ ...on, INTERTEXT_LOCAL_FOR: 'both' }, 'readers'));
  assert.throws(() => localModelSetting({ ...on, INTERTEXT_LOCAL_FOR: 'everything' }, 'text'), /readers, text or both/);
});

test('H-040: the reader\'s Responses request becomes a chat completion with the same schema, without tools', () => {
  const schema = { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] };
  const body = toReaderCompletion({
    model: 'gpt-5.6-terra',
    instructions: 'You are role-playing as a reader.',
    input: [
      { role: 'user', content: 'Table of contents.' },
      { role: 'assistant', content: 'Why?' },
      { role: 'user', content: 'Choose your next action now.' },
    ],
    tools: [{ type: 'web_search' }],
    text: { format: { type: 'json_schema', name: 'reader_action', strict: true, schema } },
  }, 'hemmingway-1-mlx');
  assert.deepEqual(body, {
    model: 'hemmingway-1-mlx',
    stream: false,
    chat_template_kwargs: { enable_thinking: false },
    max_tokens: 1500,
    messages: [
      { role: 'system', content: 'You are role-playing as a reader.\n\n/no_think' },
      { role: 'user', content: 'Table of contents.' },
      { role: 'assistant', content: 'Why?' },
      { role: 'user', content: 'Choose your next action now.' },
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'reader_action', strict: true, schema } },
  });
  assert.equal(readerOutputText({ choices: [{ message: { content: '<think>Hm.</think>```json\n{"action":"continue"}\n```' } }] }), '{"action":"continue"}');
});

test('H-040: the reader\'s local client returns output_text, as the Responses API does', async () => {
  const c = localResponsesClient({ model: 'm', baseURL: 'http://x/v1' }, { fetchImpl: async (url, init) => {
    assert.equal(url, 'http://x/v1/chat/completions');
    assert.equal(JSON.parse(init.body).response_format.type, 'json_schema');
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"action":"finish"}' } }] }) };
  } });
  const r = await c.responses.create({ instructions: 'I.', input: [], text: { format: { type: 'json_schema', name: 'a', schema: {} } } });
  assert.equal(r.output_text, '{"action":"finish"}');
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
    chat_template_kwargs: { enable_thinking: false },
    max_tokens: 1500,
    messages: [
      { role: 'system', content: 'Instructions.\n\nThe passage.\n\nGo on.\n\n/no_think' },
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
test('with the local model set for the text, the draft and the revision go to it', async () => {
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
  process.env.INTERTEXT_LOCAL_FOR = 'text';
  const out = { code: 200, body: null, status(c) { out.code = c; return out; }, json(b) { out.body = b; return out; } };
  try {
    await handler({ method: 'POST', body: {
      textId: 'digital-plenitude', sectionIndex: 0, edition: 'original', message: 'Does the museum still decide?',
      sectionHistory: [], history: [], shownImages: [], shownMedia: [],
    } }, out);
  } finally {
    delete process.env.INTERTEXT_LOCAL_MODEL;
    delete process.env.INTERTEXT_LOCAL_FOR;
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

// H-040: with only INTERTEXT_LOCAL_MODEL set, the local model is for the readers and the text keeps its
// own model.
test('with the local model set only for the readers (the default), the text keeps its own model', async () => {
  const cwd = process.cwd();
  process.chdir(path.join(__dirname, '..', '..'));
  const handler = require('../../api/chat');
  const anthropicCalls = [];
  handler.setClient({ messages: { create: async (params) => {
    anthropicCalls.push(params);
    return { content: [{ type: 'text', text: 'A reply about the world.' }], usage: {} };
  } } });
  handler.setLocalClient({ messages: { create: async () => { throw new Error('the local model was called'); } } });
  process.env.INTERTEXT_LOCAL_MODEL = 'hemmingway-1-mlx';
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
  assert.equal(anthropicCalls.length, 2);
  assert.equal(anthropicCalls[0].model, 'claude-sonnet-5-5');
  assert.equal(out.body.localModel, undefined);
});

test('with the local revision off, the local model writes the draft only', async () => {
  const cwd = process.cwd();
  process.chdir(path.join(__dirname, '..', '..'));
  const handler = require('../../api/chat');
  const localCalls = [];
  handler.setClient({ messages: { create: async () => { throw new Error('the Anthropic client was called'); } } });
  handler.setLocalClient({ messages: { create: async (params) => {
    localCalls.push(params);
    return { content: [{ type: 'text', text: 'A draft about the world.' }], usage: {} };
  } } });
  Object.assign(process.env, { INTERTEXT_LOCAL_MODEL: 'm', INTERTEXT_LOCAL_FOR: 'both', INTERTEXT_LOCAL_REVISION: 'off' });
  const out = { code: 200, body: null, status(c) { out.code = c; return out; }, json(b) { out.body = b; return out; } };
  try {
    await handler({ method: 'POST', body: {
      textId: 'digital-plenitude', sectionIndex: 0, edition: 'original', message: 'Why?',
      sectionHistory: [], history: [], shownImages: [], shownMedia: [],
    } }, out);
  } finally {
    for (const k of ['INTERTEXT_LOCAL_MODEL', 'INTERTEXT_LOCAL_FOR', 'INTERTEXT_LOCAL_REVISION']) delete process.env[k];
    handler.setLocalClient(null);
    process.chdir(cwd);
  }
  assert.equal(out.code, 200, JSON.stringify(out.body));
  assert.equal(localCalls.length, 1);
  assert.equal(out.body.revision, undefined);
  assert.equal(out.body.response, 'A draft about the world.');
});
