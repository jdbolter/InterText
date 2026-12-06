// The only network calls this module knows how to make are POSTs to the chat
// endpoint below. There is deliberately no function anywhere in this file (or
// called from it) that can reach the evolve endpoint — synthetic runs must never
// publish or otherwise alter production or evolving text data. If a future change
// needs that endpoint for some reason, that's a decision to make explicitly and
// visibly, not something to bolt on here.
'use strict';

const http = require('node:http');
const https = require('node:https');
const { localModelSetting } = require('../../api/_lib/local-model');

/**
 * Confirms {baseUrl} is actually serving before a run starts, so a run fails fast
 * with a clear message instead of failing confusingly on its first turn.
 */
async function checkServerReachable(baseUrl) {
  let res;
  try {
    // Any response (including a 404) proves something is listening; only a
    // connection-level failure means the server isn't there.
    res = await fetch(baseUrl, { method: 'GET' });
  } catch (err) {
    throw new Error(
      `Could not reach the InterText server at ${baseUrl}.\n` +
        '  Is `vercel dev` running from the project root? Start it with:\n' +
        '    vercel dev\n' +
        '  or pass a different address with --base-url.\n' +
        `  (${err.message})`
    );
  }
  return res.status;
}

/**
 * POSTs to /api/chat and returns the parsed JSON body. Throws a descriptive Error
 * on a connection failure or a non-2xx response — callers don't need to inspect
 * res.ok themselves.
 */
async function postChat(baseUrl, body, env = process.env) {
  let res;
  try {
    // H-040: a text written by a local model can take more than five minutes a turn, longer than
    // fetch will wait for a response (300 s). With the local model writing the text, the request is
    // made without that limit.
    const post = localModelSetting(env, 'text') ? postWithoutTimeout : fetch;
    res = await post(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    const cause = err && err.cause && (err.cause.code || err.cause.message);
    throw new Error(
      `Request to ${baseUrl}/api/chat failed: ${err.message}${cause ? ` (${cause})` : ''}. Is \`vercel dev\` still running?`
    );
  }

  let data;
  const text = await res.text();
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${baseUrl}/api/chat returned non-JSON (status ${res.status}): ${text.slice(0, 300)}`);
  }

  if (!res.ok) {
    throw new Error(`${baseUrl}/api/chat returned ${res.status}: ${data.error || text.slice(0, 300)}`);
  }
  return data;
}

// A POST that waits as long as the server takes, returning what postChat reads of a fetch response. Private:
// postChat calls it only for its own /api/chat URL (the guards in noEvolve.test.js pin the exports).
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
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => text });
      });
      res.on('error', reject);
    });
    req.setTimeout(0);
    req.on('error', reject);
    req.end(body);
  });
}

module.exports = { checkServerReachable, postChat };
