const Anthropic = require('@anthropic-ai/sdk');
const fs = require('fs');
const path = require('path');
const {
  EDITORIAL_DELIVERY_TOOL,
  buildEditorialDeliveryTool,
  extractEditorialDelivery,
  extractMarkerDelivery,
  formatPriorSectionSummaries,
  isEditorialEdition,
  prepareEditorialReading,
  prepareVersionedReading,
} = require('./_lib/editorial-reading');
const { loadCurrentSection } = require('./_lib/editorial-store');
const {
  buildContinuationInstructions,
  continuationUserMessage,
  normalizeContinueHistory,
  openingSectionText,
  resolveFirstContinuation,
} = require('./_lib/reading-continuation');
const { editorialModel, loadLibraryList, mainLineStatement, mainLineText, sectionLabelLine, textModel } = require('./_lib/text-extras');
const { reviseReply, shownToReader } = require('./_lib/reply-revision');
const {
  annotateLibraryList,
  checkCitations,
  citationMarkersOn,
  dropWrittenSourceList,
  listIds,
  introducedIds,
  introducedLine,
  loadReferences,
  markWebCitations,
  stripWebTokens,
  webUsed,
} = require('./_lib/citations');
const { systemBlocks } = require('./_lib/system-prompt');
const { applyMediaTokens, mediaPromptText } = require('./_lib/media');
const { localClient, localModelSetting } = require('./_lib/local-model');

// The client is made on first use, and a test may put a stand-in in its place (setClient).
let client = null;
function getClient() {
  if (!client) client = new Anthropic();
  return client;
}

// H-039: with INTERTEXT_LOCAL_MODEL set, the draft and the revision go to a model on the author's own
// computer (LM Studio); a test may put a stand-in in its place (setLocalClient).
let localStandIn = null;
function getLocalClient(setting) {
  return localStandIn || localClient(setting);
}

const ALLOWED_TEXT_IDS = ['digital-plenitude', 'intertext-paper'];
const configCache = {};
const sectionCache = {};

function getConfig(textId) {
  if (!configCache[textId]) {
    configCache[textId] = require(path.join(process.cwd(), textId, 'config.js'));
  }
  return configCache[textId];
}

function getSections(textId) {
  if (!sectionCache[textId]) {
    const config = getConfig(textId);
    sectionCache[textId] = config.sectionFiles.map(file =>
      fs.readFileSync(path.join(config.sectionsDir, file), 'utf8')
    );
  }
  return sectionCache[textId];
}

async function loadEvolved(textId) {
  if (process.env.KV_REST_API_URL) {
    try {
      const { Redis } = require('@upstash/redis');
      const redis = new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });
      return (await redis.get(`evolved:${textId}`)) || {};
    } catch (err) {
      console.error('KV read failed:', err.message);
      return {};
    }
  }
  try {
    const all = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'evolved_sections.json'), 'utf8'));
    return all[textId] || {};
  } catch {
    return {};
  }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const {
    message,
    history,
    sectionIndex = 0,
    shownImages = [],
    shownMedia = [],
    textId,
    action,
    sectionHistory = null,
    edition,
    presentedFundEntryIds = [],
    editorialVersionId = null,
    priorSectionSummaries = [],
    firstContinuation: requestedFirstContinuation = false,
  } = req.body;
  const continuing = action === 'continue';
  // A reader who declined to contribute can still ask to see the original rather
  // than the collectively-evolved edition. Either way this session changes nothing.
  const useOriginal = edition === 'original';

  if (!ALLOWED_TEXT_IDS.includes(textId)) {
    return res.status(400).json({ error: 'Unknown text' });
  }

  if (!continuing && (!message || typeof message !== 'string' || !message.trim())) {
    return res.status(400).json({ error: 'Empty message' });
  }

  const config = getConfig(textId);
  const sections = getSections(textId);
  const idx = Math.max(0, Math.min(Math.floor(sectionIndex), sections.length - 1));
  let editorialReading = null;
  let sectionText;
  // H-011: a text whose model cannot be forced to call a tool reads its editorial packages by
  // markers in the prose, and its editorial readings go through the same pipeline as ordinary
  // ones (revision pass, citation notes, main line, introductions).
  // (The local editorial-spine/editorial-fund experiments keep their forced-tool delivery.)
  const markerDelivery = config.editorialDelivery === 'markers' && !isEditorialEdition(edition);
  if (isEditorialEdition(edition)) {
    try {
      editorialReading = prepareEditorialReading({
        textId,
        sectionIndex: idx,
        edition,
        presentedFundEntryIds,
      });
      sectionText = editorialReading.sectionText;
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  } else if (!useOriginal) {
    try {
      const versioned = await loadCurrentSection({
        textId,
        sectionIndex: idx,
        versionId: typeof editorialVersionId === 'string' ? editorialVersionId : null,
      });
      if (versioned) {
        editorialReading = prepareVersionedReading({
          sectionPackage: versioned.sectionPackage,
          presentedFundEntryIds,
          delivery: markerDelivery ? 'markers' : 'tool',
        });
        sectionText = editorialReading.sectionText;
      }
    } catch (err) {
      console.error(`Versioned editorial read failed for ${textId}[${idx}]:`, err.message);
      return res.status(409).json({ error: 'The current edition changed or could not be loaded' });
    }
    if (!editorialReading) {
      const evolved = await loadEvolved(textId);
      sectionText = evolved[idx] ?? sections[idx];
    }
  } else {
    sectionText = sections[idx];
  }
  const sectionName = config.sectionNames[idx];

  // Continuation uses this section's exchanges, not the previous chapter's ending.
  // New clients send the current section's history for both questions and
  // continuations. Falling back to the legacy global history keeps older clients
  // compatible without forcing current clients to resend every earlier exchange.
  const context = Array.isArray(sectionHistory) ? sectionHistory : history;
  const firstContinuation = resolveFirstContinuation({
    continuing,
    requestedFirstContinuation,
    context,
  });
  const priorSectionMemory = formatPriorSectionSummaries(priorSectionSummaries, idx);
  const promptedSectionText = firstContinuation ? openingSectionText(sectionText) : sectionText;
  // Keep the opening deterministic: optional material can enter on later turns,
  // once the guide has a real section cursor and has reached the relevant anchor.
  const toolDelivery = Boolean(editorialReading) && !markerDelivery;
  const fullPipeline = !editorialReading || markerDelivery;
  const offeredFundEntryIds = editorialReading && !firstContinuation
    ? editorialReading.offeredFundEntryIds
    : [];
  const editorialFundText = editorialReading && !firstContinuation
    ? editorialReading.fundText
    : null;
  // H-005: citation markers, for ordinary readings of a text that turns them on.
  const markers = fullPipeline && citationMarkersOn(config);
  function withoutWebMarkers(msgs) {
    if (!markers) return msgs;
    return msgs.map(m => (m && m.role === 'assistant' && typeof m.content === 'string'
      ? { ...m, content: stripWebTokens(m.content) }
      : m));
  }
  const messages = [
    ...(Array.isArray(context)
      ? (toolDelivery ? context : withoutWebMarkers(normalizeContinueHistory(context, config.continuationWording)))
      : []),
    { role: 'user', content: continuing ? continuationUserMessage(firstContinuation, toolDelivery ? null : config.continuationWording) : message.trim() }
  ];
  const continuationInstructions = buildContinuationInstructions({
    continuing,
    firstContinuation,
    editorialReading: toolDelivery,
    continuationVoice: config.continuationVoice,
    wording: config.continuationWording,
  });
  // H-003: a section's fund of citable works, for ordinary readings only.
  const rawLibraryList = loadLibraryList(config, idx, { editorial: toolDelivery });
  // H-008: each listed work carries how it is mentioned (introduced on first mention, note only,
  // the work's own); a line before the reply names the writers introduced so far (2026-11-14).
  const libraryListText = rawLibraryList && citationMarkersOn(config)
    ? annotateLibraryList(rawLibraryList, loadReferences(config))
    : rawLibraryList;
  const introducedSoFar = rawLibraryList && citationMarkersOn(config)
    ? introducedLine(introducedIds(
      [...(Array.isArray(history) ? history : []), ...(Array.isArray(sectionHistory) ? sectionHistory : [])],
      loadReferences(config)), loadReferences(config))
    : null;

  // 2026-11-14: the prompt is ordered so that what stays the same through a section comes first
  // and is cached (the instructions, the passage, the library list), and what changes from turn
  // to turn comes after it (see api/_lib/system-prompt.js).
  const system = systemBlocks({
    stable: [
      config.behavioralInstructions,
      // H-005: the citing rule, only where the section has a fund of citable works.
      libraryListText && typeof config.libraryInstruction === 'string' ? config.libraryInstruction : null,
      sectionLabelLine(config, sectionName, idx),
      mainLineText(config, idx),
      `The reader has just been shown this framing before their first message: "${config.sectionIntros[idx]}"`,
      editorialReading ? editorialReading.instructions : null,
      editorialReading ? editorialReading.memoryInstructions : null,
    ],
    passage: promptedSectionText,
    library: libraryListText,
    perTurn: [
      continuationInstructions,
      (config.sectionImagePrompts[idx] || [])
        .filter(({ id }) => !shownImages.includes(id))
        .map(({ prompt }) => prompt)
        .join('\n\n') || null,
      // H-018: the section's checked videos, images and pages not yet shown.
      mediaPromptText(config, idx, shownMedia),
      introducedSoFar,
      editorialReading && priorSectionMemory ? priorSectionMemory : null,
      editorialFundText,
    ],
  });

  try {
    const client = getClient();
    // H-039: a local model writes the draft (and revises it) when one is set; editorial readings that
    // force a tool call stay on the editorial model.
    const local = toolDelivery ? null : localModelSetting(process.env, 'text');
    const draftClient = local ? getLocalClient(local) : client;
    const response = await draftClient.messages.create({
      // Editorial readings force a tool call, which needs a model that supports it (see editorialModel).
      model: local ? local.model : (toolDelivery ? editorialModel(config) : textModel(config)),
      // 2048 was too tight: adaptive thinking can consume the whole budget on a hard
      // turn, leaving no tokens for the actual reply and forcing the empty-completion
      // 502 below — confirmed in practice by several consecutive real turns. Response
      // text itself is short (config.behavioralInstructions caps it around 250 words),
      // so this is headroom for thinking, not an invitation to write longer replies.
      max_tokens: 4096,
      // Sonnet 5 runs adaptive thinking by default when this is omitted (Sonnet 4.6 didn't) —
      // pinned explicitly so behavior doesn't shift silently on a future model swap.
      thinking: { type: 'adaptive' },
      system,
      // Keep the two editorial conditions controlled: neither may acquire new
      // substantive material from web search. Ordinary/evolving readings retain
      // the existing bounded search capability.
      ...(local ? {} : toolDelivery
        ? {
            tools: [buildEditorialDeliveryTool(offeredFundEntryIds)],
            tool_choice: {
              type: 'tool',
              name: EDITORIAL_DELIVERY_TOOL,
              disable_parallel_tool_use: true,
            },
          }
        : { tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 5 }] }),
      messages
    });

    const lastNonTextIdx = response.content.reduce((acc, b, i) => b.type !== 'text' ? i : acc, -1);
    const postBlocks = response.content.filter((b, i) => b.type === 'text' && i > lastNonTextIdx);
    const seen = new Set();
    const citations = [];
    response.content.forEach(b => {
      if (b.type === 'web_search_tool_result') {
        (b.content || []).forEach(r => {
          if (r.url && !seen.has(r.url)) {
            seen.add(r.url);
            citations.push({ title: r.title || r.url, url: r.url });
          }
        });
      }
    });
    let text;
    let webSources = [];
    let editorialResult = null;
    let sectionComplete;
    if (toolDelivery) {
      let delivery;
      try {
        delivery = extractEditorialDelivery(response.content, offeredFundEntryIds);
      } catch (err) {
        console.error(`Invalid editorial completion for ${textId}[${idx}]:`, err.message);
        return res.status(502).json({ error: 'Invalid editorial completion' });
      }
      text = delivery.text;
      sectionComplete = continuing && !firstContinuation && delivery.sectionComplete;
      editorialResult = {
        edition,
        packageVersionId: editorialReading.sectionPackage.versionId,
        offeredFundEntryIds,
        usedFundEntryIds: delivery.usedFundEntryIds,
        sectionSummary: delivery.sectionSummary,
        trackingComplete: delivery.trackingComplete,
        trackingMethod: 'required-tool',
      };
    } else {
      if (markers) {
        const marked = markWebCitations(postBlocks);
        text = marked.text;
        webSources = marked.web;
      } else {
        text = postBlocks.map(b => b.text).join('');
      }
      sectionComplete = continuing && !firstContinuation && /\[\[SECTION_COMPLETE\]\]/.test(text);
      text = text.replace(/\[\[SECTION_COMPLETE\]\]/g, '').trim();
      if (markers) text = dropWrittenSourceList(text);
      if (editorialReading) {
        // H-011: fund markers and the private section memory are read and removed here,
        // before the revision pass and before anyone sees the reply.
        const delivered = extractMarkerDelivery(text, offeredFundEntryIds);
        text = delivered.text;
        editorialResult = {
          edition,
          packageVersionId: editorialReading.sectionPackage.versionId,
          offeredFundEntryIds,
          usedFundEntryIds: delivered.usedFundEntryIds,
          ...(delivered.sectionSummary ? { sectionSummary: delivered.sectionSummary } : {}),
          trackingComplete: true,
          trackingMethod: 'markers',
        };
      }
    }

    // An empty completion (e.g. thinking consuming the whole max_tokens budget on a
    // hard turn) is a failure, not a valid reply — must not return 200 with empty
    // text, since the client only pushes successful turns into `history`, and a
    // silent empty-but-200 response causes that turn to vanish from context.
    if (!text.trim() && !sectionComplete) {
      console.error(`chat produced empty completion for ${textId}[${idx}]`);
      return res.status(502).json({ error: 'Empty completion' });
    }

    // H-004b: an optional second pass rewrites the draft into the text's voice
    // (ordinary readings only). The draft is returned beside it for measurement.
    let revision = null;
    // H-040: a local text may be set to skip its revision (INTERTEXT_LOCAL_REVISION=off).
    if (fullPipeline && text.trim() && !(local && local.revision === false)) {
      const draft = text;
      const revised = await reviseReply({
        client: local ? draftClient : client,
        ...(local ? { model: local.model } : {}),
        config,
        readerMessage: continuing ? '' : message,
        continuing,
        draft,
        // H-010: what the reader has been shown, the section the work holds, the main line
        shown: shownToReader({ intro: config.sectionIntros && config.sectionIntros[idx], history: context }),
        sectionText,
        mainLine: continuing ? null : mainLineStatement(config, idx),
      });
      if (revised.reason !== 'not configured') {
        revision = { draft, applied: revised.applied, model: revised.model, ...(revised.reason ? { reason: revised.reason } : {}), usage: revised.usage || null };
        text = revised.text;
      }
    }

    // H-005: keep only markers for works in this section's fund (and pages its entry
    // gives), and return the notes; the interface numbers them and shows the references.
    let notes = null;
    if (markers) {
      const checked = checkCitations(text, {
        allowedIds: listIds(libraryListText),
        references: loadReferences(config),
      });
      text = checked.text;
      notes = { library: checked.library, web: webUsed(text, webSources) };
    }

    // H-018: only items on the section's media list survive, once each.
    const mediaApplied = applyMediaTokens(text, config, idx);
    text = mediaApplied.text;

    if (!markers && citations.length > 0) {
      text += '\n\nSources: ' + citations.slice(0, 5).map(c => `[${c.title}](${c.url})`).join(' · ');
    }
    return res.status(200).json({
      response: text,
      ...(continuing ? { sectionComplete } : {}),
      ...(editorialResult ? { editorial: editorialResult } : {}),
      ...(revision ? { revision, usage: response.usage || null } : {}),
      ...(notes ? { notes } : {}),
      ...(mediaApplied.media ? { media: mediaApplied.media } : {}),
      ...(local ? { localModel: local.model } : {}),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'API error' });
  }
};

module.exports.setClient = (c) => { client = c; };
module.exports.setLocalClient = (c) => { localStandIn = c; };
