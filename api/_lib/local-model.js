'use strict';

// H-039: a local model for the text's replies and the revision pass, served by LM Studio (or any
// server that speaks the OpenAI chat-completions protocol) on the author's own computer.
//
// Off unless INTERTEXT_LOCAL_MODEL is set (in .env.local or on the command line), so that a text's
// config, its tests and the live site are unchanged. When it is set, the draft and the revision go to
// that model; everything else (evolution, editorial proposals, the synthetic readers) stays where it
// was. The live site cannot reach a model on the author's computer: this is for `npm run dev` and
// reading rounds only.
//
//   INTERTEXT_LOCAL_MODEL     the model's identifier as the server lists it (LM Studio, Developer tab)
//   INTERTEXT_LOCAL_BASE_URL  the server's address (default http://localhost:1234/v1)
//
// The adapter takes the Anthropic messages.create parameters the handler already builds and returns
// a response of the same shape, so the rest of the pipeline (markers, citations, media, the revision
// check) is the same for every model. What only Anthropic offers is dropped on the way: prompt
// caching marks, thinking settings, the web-search tool.

const DEFAULT_BASE_URL = 'http://localhost:1234/v1';

function localModelSetting(env = process.env) {
  const model = typeof env.INTERTEXT_LOCAL_MODEL === 'string' ? env.INTERTEXT_LOCAL_MODEL.trim() : '';
  if (!model) return null;
  const base = typeof env.INTERTEXT_LOCAL_BASE_URL === 'string' && env.INTERTEXT_LOCAL_BASE_URL.trim()
    ? env.INTERTEXT_LOCAL_BASE_URL.trim()
    : DEFAULT_BASE_URL;
  return { model, baseURL: base.replace(/\/+$/, '') };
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

function toChatCompletion(params, model) {
  const messages = [];
  const system = textOf(params.system);
  if (system.trim()) messages.push({ role: 'system', content: system });
  for (const m of Array.isArray(params.messages) ? params.messages : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const text = textOf(m.content);
    if (text.trim()) messages.push({ role: m.role, content: text });
  }
  const body = { model, messages, stream: false };
  if (Number.isInteger(params.max_tokens) && params.max_tokens > 0) body.max_tokens = params.max_tokens;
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
function localClient(setting, { fetchImpl = globalThis.fetch } = {}) {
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

module.exports = {
  DEFAULT_BASE_URL,
  fromChatCompletion,
  localClient,
  localModelSetting,
  stripThinking,
  textOf,
  toChatCompletion,
};
