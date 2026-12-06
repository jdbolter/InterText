'use strict';

// H-039: a local model for the text's replies and the revision pass, served by LM Studio (or any
// server that speaks the OpenAI chat-completions protocol) on the author's own computer.
//
// Off unless INTERTEXT_LOCAL_MODEL is set (in .env.local or on the command line), so that a text's
// config, its tests and the live site are unchanged. When it is set, INTERTEXT_LOCAL_FOR says what the
// local model does (H-040): 'readers' (the default) simulates the synthetic readers, while the text keeps
// its own model; 'text' writes the text's draft and revision; 'both' does both. Evolution and editorial
// proposals always stay where they were. The live site cannot reach a model on the author's computer:
// this is for `npm run dev` and reading rounds only.
//
//   INTERTEXT_LOCAL_MODEL     the model's identifier as the server lists it (LM Studio, Developer tab)
//   INTERTEXT_LOCAL_FOR       readers (default) | text | both
//   INTERTEXT_LOCAL_BASE_URL  the server's address (default http://localhost:1234/v1)
//   INTERTEXT_LOCAL_REVISION  on (default) | off: whether the local model also revises its draft. `vercel dev`
//                             stops a request after five minutes, and a local draft and revision together can
//                             take longer; off halves the turn (the draft is then what the reader sees).
//
// The adapter takes the Anthropic messages.create parameters the handler already builds and returns
// a response of the same shape, so the rest of the pipeline (markers, citations, media, the revision
// check) is the same for every model. What only Anthropic offers is dropped on the way: prompt
// caching marks, thinking settings, the web-search tool.

const http = require('node:http');
const https = require('node:https');

const DEFAULT_BASE_URL = 'http://localhost:1234/v1';

// A long prompt on a local model can take minutes before the first byte of its reply, longer than fetch
// waits (300 s). The local clients post through node:http, which waits as long as the server takes.
function postWithoutTimeout(url, { method = 'POST', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === 'https:' ? https : http).request(u, {
      method,
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
      res.on('error', reject);
    });
    req.setTimeout(0);
    req.on('error', reject);
    req.end(body);
  });
}
const USES = { readers: ['readers'], text: ['text'], both: ['readers', 'text'] };

// `use` is 'text' or 'readers': the setting is returned only if the local model is to do that job.
function localModelSetting(env = process.env, use = 'text') {
  const model = typeof env.INTERTEXT_LOCAL_MODEL === 'string' ? env.INTERTEXT_LOCAL_MODEL.trim() : '';
  if (!model) return null;
  const scope = typeof env.INTERTEXT_LOCAL_FOR === 'string' && env.INTERTEXT_LOCAL_FOR.trim()
    ? env.INTERTEXT_LOCAL_FOR.trim().toLowerCase()
    : 'readers';
  if (!USES[scope]) throw new Error(`INTERTEXT_LOCAL_FOR must be readers, text or both (it is "${env.INTERTEXT_LOCAL_FOR}").`);
  if (!USES[scope].includes(use)) return null;
  const base = typeof env.INTERTEXT_LOCAL_BASE_URL === 'string' && env.INTERTEXT_LOCAL_BASE_URL.trim()
    ? env.INTERTEXT_LOCAL_BASE_URL.trim()
    : DEFAULT_BASE_URL;
  const revision = typeof env.INTERTEXT_LOCAL_REVISION === 'string' && /^(off|no|false|0)$/i.test(env.INTERTEXT_LOCAL_REVISION.trim())
    ? false
    : true;
  return { model, baseURL: base.replace(/\/+$/, ''), revision };
}

// The text of an Anthropic `system` (a string or an array of text blocks) or message `content`
// (a string or an array of blocks). Blocks other than text are not sent to the local model.
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(b => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim())
    .map(b => b.text)
    .join('\n\n');
}

// Models built on Qwen think aloud before replying unless told not to; at local speeds that thinking can
// take minutes (2026-12-06: a draft alone ran past vercel dev's five-minute limit). `/no_think` at the
// end of the system prompt turns it off for Qwen models and is ignored as text by others; the
// chat-template switch does the same where the server passes it on.
const NO_THINK = '/no_think';
// A reply of the text's length (250 words) needs well under this; it caps a runaway generation.
const LOCAL_MAX_TOKENS = 1500;

function withNoThink(system) {
  return system.trim() ? `${system}\n\n${NO_THINK}` : NO_THINK;
}

function toChatCompletion(params, model) {
  const messages = [];
  const system = textOf(params.system);
  messages.push({ role: 'system', content: withNoThink(system) });
  for (const m of Array.isArray(params.messages) ? params.messages : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const text = textOf(m.content);
    if (text.trim()) messages.push({ role: m.role, content: text });
  }
  const body = { model, messages, stream: false, chat_template_kwargs: { enable_thinking: false } };
  body.max_tokens = Number.isInteger(params.max_tokens) && params.max_tokens > 0
    ? Math.min(params.max_tokens, LOCAL_MAX_TOKENS)
    : LOCAL_MAX_TOKENS;
  return body;
}

// Models built on Qwen may think aloud in <think> tags before the reply; only the reply is kept.
function stripThinking(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/^[\s\S]*<\/think>/, '')
    .trim();
}

function fromChatCompletion(json) {
  const choice = json && Array.isArray(json.choices) ? json.choices[0] : null;
  const text = stripThinking(choice && choice.message ? choice.message.content : '');
  const u = (json && json.usage) || {};
  return {
    content: text ? [{ type: 'text', text }] : [],
    stop_reason: choice && choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn',
    usage: {
      input_tokens: Number.isInteger(u.prompt_tokens) ? u.prompt_tokens : 0,
      output_tokens: Number.isInteger(u.completion_tokens) ? u.completion_tokens : 0,
    },
  };
}

// A client with the one method the handler and the revision pass use.
function localClient(setting, { fetchImpl = postWithoutTimeout } = {}) {
  return {
    local: true,
    model: setting.model,
    messages: {
      async create(params) {
        const res = await fetchImpl(`${setting.baseURL}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(toChatCompletion(params, setting.model)),
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          const err = new Error(`local model ${setting.model} at ${setting.baseURL}: ${res.status} ${detail.slice(0, 200)}`);
          err.status = res.status;
          throw err;
        }
        return fromChatCompletion(await res.json());
      },
    },
  };
}

// H-040: the synthetic reader asks for its action through OpenAI's Responses interface, with a JSON
// schema the reply must follow. This client takes those parameters and asks the local server for a chat
// completion with the same schema (structured output), returning `output_text` as the Responses API
// does. Web search is not available locally: the tools are dropped (the reader's profile is run without
// search, so its instructions do not promise it).
function toReaderCompletion(params, model) {
  const messages = [];
  messages.push({ role: 'system', content: withNoThink(typeof params.instructions === 'string' ? params.instructions : '') });
  for (const m of Array.isArray(params.input) ? params.input : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const text = textOf(m.content);
    if (text.trim()) messages.push({ role: m.role, content: text });
  }
  const body = { model, messages, stream: false, chat_template_kwargs: { enable_thinking: false }, max_tokens: LOCAL_MAX_TOKENS };
  const format = params.text && params.text.format;
  if (format && format.type === 'json_schema' && format.schema) {
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: format.name || 'response', strict: format.strict !== false, schema: format.schema },
    };
  }
  return body;
}

// The JSON the reader asked for, without thinking aloud or a code fence around it.
function readerOutputText(json) {
  const choice = json && Array.isArray(json.choices) ? json.choices[0] : null;
  return stripThinking(choice && choice.message ? choice.message.content : '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
}

function localResponsesClient(setting, { fetchImpl = postWithoutTimeout } = {}) {
  return {
    local: true,
    model: setting.model,
    responses: {
      async create(params) {
        const res = await fetchImpl(`${setting.baseURL}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(toReaderCompletion(params, setting.model)),
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          const err = new Error(`local model ${setting.model} at ${setting.baseURL}: ${res.status} ${detail.slice(0, 200)}`);
          err.status = res.status;
          throw err;
        }
        return { output_text: readerOutputText(await res.json()) };
      },
    },
  };
}

module.exports = {
  DEFAULT_BASE_URL,
  fromChatCompletion,
  localClient,
  localResponsesClient,
  readerOutputText,
  toReaderCompletion,
  localModelSetting,
  stripThinking,
  textOf,
  toChatCompletion,
};
