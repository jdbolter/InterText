# Local models in InterText: what was tried, and why it did not work

*Branch `dev-local`, 6–7 December 2026 (hand-offs H-039 and H-040 in the vault). The branch is kept as a record;
work continues on `dev`. Nothing here is on `dev` or `main`.*

## What was tried
**The model.** Hemmingway-1, an open 27B writing model (a fine-tune of Qwen3.8-27B; model card: CC BY-NC 4.0, free
for non-commercial use), 8-bit MLX build (28.6 GB), served by LM Studio on the Mac mini (M5 Pro, 64 GB) at
`http://localhost:1234/v1` under the identifier `hemmingway-1-mlx`.

**The code** (all switched off unless `INTERTEXT_LOCAL_MODEL` is set; with it unset the branch behaves as `dev`):
- `api/_lib/local-model.js` sends the requests the app already builds for Anthropic (the text) and for OpenAI's
  Responses API (the synthetic reader) to LM Studio as OpenAI chat completions, and hands back responses of the
  original shape, so the rest of the pipeline is unchanged. It drops what only those services offer (prompt-cache
  marks, thinking settings, web search), asks for structured output with the reader's JSON schema, removes any
  `<think>` passage, asks Qwen models not to think (`/no_think` and the chat-template switch), caps a local reply at
  1500 tokens, and posts without fetch's 300-second limit.
- Settings in `.env.local`:
  - `INTERTEXT_LOCAL_MODEL`: the model's identifier in LM Studio.
  - `INTERTEXT_LOCAL_FOR`: `readers` (default), `text` or `both`.
  - `INTERTEXT_LOCAL_REVISION`: `on` (default) or `off`, whether the local model also revises its own draft.
  - `INTERTEXT_LOCAL_BASE_URL`: the server's address, if not the default.
- `synthetic-reader/cli.js` uses the local model for the reader when the scope includes readers (no web search, no
  OpenAI key); `synthetic-reader/lib/chatClient.js` waits without a time limit when the text is local.
- Tests: `editorial/test/local-model.test.js` and two in `synthetic-reader/test/chatClient.test.js`.

## What happened
1. **The text on Hemmingway-1, read in the browser (H-039).** The prose was good: argument rather than chat, about
   220 words, citations to listed works that passed the citation check, no self-reference. Its weaknesses were
   stock contrasts ("rather than merely", "no longer … ; …", "X made the reader a navigator; Y makes the reader an
   interlocutor") and a vague closing sentence. **But one turn, draft and revision, took about three minutes.** For a
   reader waiting at the page that is far too slow; Sonnet takes seconds.
2. **An overnight round with everything local (H-040, `INTERTEXT_LOCAL_FOR=both`).** The local reader worked as a
   mechanism: it returned its action in the JSON schema, with a sensible private reflection. The round failed four
   times, each time on the first turn:
   - **Fetch's limit.** The reader's request to the text gave up at 300 seconds ("fetch failed"). Fixed: the reader
     now waits.
   - **`vercel dev`'s limit.** The local server itself stops any request after five minutes (HeadersTimeoutError,
     status 500), and a local draft and revision took longer. This limit cannot be changed from InterText. Added a
     switch to skip the local revision.
   - **Still over five minutes with the draft alone.** The likely cause was Qwen's thinking before replying, within
     a 4096-token allowance. Added the no-thinking request and the 1500-token cap.
   - Jay then judged the approach unsuitable (2026-12-07). No round completed.
3. **A local reader misread its role.** The cooperative colleague, shown only the section's opening box, finished
   at once ("The passage has ended and there is nothing further to read"), not knowing that pressing Enter brings
   more.

## Why it does not suit this application
- **Speed.** InterText's prompts are long (instructions, the section's passage, the library list, the points: about
  10–12K tokens before the conversation grows) and every turn makes two calls (draft and revision). On a 27B
  model on the Mac, reading such a prompt and writing a reply takes minutes, not seconds. Unlike Anthropic's prompt
  cache, LM Studio cannot keep the section's prefix when calls alternate between different prompts (the text's,
  the revision's, the reader's), so each call reads its prompt from the start.
- **The five-minute ceiling.** `vercel dev` stops a request after five minutes. Even unattended batch work has to
  fit each turn within it while the text is served through `vercel dev`.
- **One model, one queue.** With the reader and the text on the same local model, their calls wait for each other.
- **Fidelity.** A reader on a local model has no web search, and a small model misread the reading harness's
  conventions (pressing Enter to read on). A text on a local model loses web search and Anthropic's prompt cache.
- **What did work:** the prose quality was better than expected; the citation markers held; the reader's
  structured output held. The limits are time and infrastructure, not the writing.

## If this is taken up again
- **Readers only, text on Sonnet** (`INTERTEXT_LOCAL_FOR=readers`): never run as a full round. The text stays fast,
  so `vercel dev`'s ceiling is not reached; the open question is the local reader's grasp of its role (point 3
  above), which the reader's instructions could make plainer.
- **Bypass `vercel dev` for batch rounds:** call the chat handler in the same process as the reader, so no request
  has a five-minute limit. A larger change, worth it only for unattended local rounds.
- **A smaller or faster model,** or a mixture-of-experts model that is active only in part (Qwen4-35B-A3B, about 3B
  active per token), for the reader at least.
- **Shorter local prompts:** no revision pass, or a shorter library list, for local work only.
